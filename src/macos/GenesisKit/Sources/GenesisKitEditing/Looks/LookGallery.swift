import GenesisKit
import SwiftUI

/// The styles of the library for one use: the first ones, or all of them with his own ones on top.
struct LookGallery: View {
    let shelf: any StyleShelf
    let isAll: Bool
    @State private var rest = LookRest()
    @Environment(\.lookIsNarrow) private var isNarrow
    static let few = 8

    var body: some View {
        let _ = RenderProbe.hit("kit.lookGallery")
        if let styles = shelf.styles {
            let chosen = shelf.chosenStyle
            if isAll {
                let own = styles.filter(\.isOwn), ready = styles.filter { !$0.isOwn }
                VStack(alignment: .leading, spacing: 10) {
                    if !own.isEmpty {
                        title("Yours")
                        tiles(own, chosen, isNamed: true)
                        title("Ready ones")
                    }
                    tiles(ready, chosen, isNamed: true)
                }
            } else {
                let few = Self.first(styles, chosen: chosen?.id, most: isNarrow ? 4 : Self.few)
                tiles(few, chosen, isNamed: styles.count <= 4)
            }
        } else {
            HStack(spacing: 8) { ProgressView().controlSize(.small); Text("The styles are on their way").font(.system(size: 12.5, weight: .medium)) }.frame(maxWidth: .infinity, minHeight: 56)
        }
    }

    /// His own ones first, then the ready ones, and the chosen one is always among them.
    static func first(_ styles: [LookStyle], chosen: String?, most: Int = few) -> [LookStyle] {
        let sorted = styles.filter(\.isOwn) + styles.filter { !$0.isOwn }
        var few = Array(sorted.prefix(most))
        if let chosen, !few.contains(where: { $0.id == chosen }), let style = styles.first(where: { $0.id == chosen }) { few[few.count - 1] = style }
        return few
    }

    private func title(_ words: String) -> some View { Text(verbatim: words).font(.system(size: 12.5, weight: .bold, design: .rounded)).foregroundStyle(ToolInk.ink.opacity(0.75)) }

    private func tiles(_ styles: [LookStyle], _ chosen: LookStyle?, isNamed: Bool) -> some View {
        ToolTiles(styles, chosen: chosen?.id, isNamed: isNamed, title: \.title, pick: shelf.choose) { style in
            LookTile(style: style, picture: shelf.picture(of: style)).onGeometryChange(for: Bool.self) { tile in
                tile.bounds(of: .scrollView(axis: .vertical)).map { $0.intersects(CGRect(origin: .zero, size: tile.size)) } ?? true
            } action: { isSeen in rest.tile(style, isSeen: isSeen, tell: shelf.seen) }
        }
    }
}

/// The tiles that are on the screen. It tells of them when they stand still, so that a scroll through all styles draws nothing.
@MainActor
final class LookRest {
    private var seen: [String: LookStyle] = [:]
    private var wait: Task<Void, Never>?

    func tile(_ style: LookStyle, isSeen: Bool, tell: @escaping ([LookStyle]) -> Void) {
        seen[style.id] = isSeen ? style : nil
        wait?.cancel()
        wait = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(350))
            guard !Task.isCancelled, let self, !self.seen.isEmpty else { return }
            tell(self.seen.values.sorted { $0.id < $1.id })
        }
    }
}

/// The picture of a style; until the app has drawn it, its name in its own letters.
struct LookTile: View {
    let style: LookStyle
    let picture: CGImage?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let _ = RenderProbe.hit("kit.lookTile")
        let shown = picture.map(ObjectIdentifier.init)
        ZStack { drawing.id(shown).transition(.opacity) }.animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: shown)
    }

    @ViewBuilder private var drawing: some View {
        if let picture {
            Image(decorative: picture, scale: 2).resizable().scaledToFit().padding(.horizontal, 4)
        } else {
            let look = style.look, words = look["type.case"]?.text == "upper" ? style.title.uppercased() : look["type.case"]?.text == "lower" ? style.title.lowercased() : style.title
            LookFittedName(text: words, font: { LookFonts.shared.font(look["type.font"]?.text ?? "inter", size: $0, weight: Int(look["type.weight"]?.number ?? 800), italic: look["type.italic"]?.flag ?? false) },
                           sizes: [17, 14.5, 12, 10, 8.5, 7])
                .foregroundStyle(HexColor.color(look["fill.color"]?.text ?? "#FFFFFF"))
                .padding(.horizontal, 6).padding(.vertical, 3)
                .background { if let box = look["box.color"]?.text { RoundedRectangle(cornerRadius: 4, style: .continuous).fill(HexColor.color(box).opacity(look["box.opacity"]?.number ?? 1)) } }
                .padding(.horizontal, 5)
        }
    }
}

/// "All 33", and the menu with everything that a person does with a style.
struct LookGalleryKeys: View {
    let shelf: any StyleShelf
    let use: LookUse
    @Binding var isAll: Bool
    let opened: LookOpened
    @State private var asks: Ask?
    @State private var name = ""
    @Environment(\.lookIsNarrow) private var isNarrow

    private enum Ask: Equatable { case save, copy(LookStyle), rename(LookStyle) }

    var body: some View {
        let _ = RenderProbe.hit("kit.lookGalleryKeys")
        let count = shelf.styles?.count ?? 0
        HStack(spacing: 4) {
            if count > (isNarrow ? 4 : LookGallery.few) || isAll {
                Button { isAll.toggle() } label: { Text(verbatim: isAll ? "Fewer" : "All \(count)") }
                    .buttonStyle(EditorKeyStyle(height: 27)).fixedSize().accessibilityLabel(isAll ? "Fewer styles" : "All \(count) styles")
            }
            MenuButton(items: items) { Image(systemName: "ellipsis").font(.system(size: 13, weight: .bold)).foregroundStyle(ToolInk.ink).frame(width: 24, height: 27) }
                .instantTooltip("Save, copy and bring back styles")
                .accessibilityLabel("More for styles")
                .popover(isPresented: Binding(get: { asks != nil }, set: { if !$0 { asks = nil } }), arrowEdge: .bottom) { question.popoverFace() }
        }
    }

    private var question: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(words.title).font(.system(size: 13, weight: .semibold))
            HStack(spacing: 8) {
                TextField("Name", text: $name, prompt: Text("Name of the style")).textFieldStyle(.roundedBorder).labelsHidden().frame(width: 190).onSubmit(answer).typesAtOnce()
                Button(words.button, action: answer).keyboardShortcut(.defaultAction).disabled(name.trimmingCharacters(in: .whitespaces).isEmpty)
            }
        }
        .padding(14)
    }

    private var words: (title: String, button: String) {
        switch asks {
        case .copy: ("Copy the style", "Copy")
        case .rename: ("Rename the style", "Rename")
        case .save, nil: ("Save this look as your style", "Save")
        }
    }

    private func answer() {
        let title = name.trimmingCharacters(in: .whitespaces)
        guard !title.isEmpty, let asked = asks else { return }
        (asks, name) = (nil, "")
        switch asked {
        case .copy(let style): shelf.take(copyOf: style, as: title)
        case .rename(let style): shelf.rename(style, as: title)
        case .save: shelf.save(as: title, over: nil)
        }
    }

    private func ask(_ what: Ask, _ start: String) { (name, asks) = (start, what) }

    private func items() -> [MenuButtonItem] {
        let style = shelf.chosenStyle, look = shelf.look, isChanged = shelf.isChanged
        var items: [MenuButtonItem] = []
        if let newer = shelf.newer { items += [.action("Take the newer \(newer.title), version \(newer.revision)") { shelf.choose(newer) }, .divider] }
        if look != nil {
            items.append(.action("Save as My Style…") { ask(.save, "") })
            if let style, style.isOwn { items.append(.action("Save over \(style.title)", enabled: isChanged) { shelf.save(as: style.title, over: style) }) }
        }
        if let style {
            items.append(.action("Copy \(style.title)…") { ask(.copy(style), "\(style.title) 2") })
            if isChanged { items.append(.action("Put Everything Back to \(style.title)") { shelf.choose(style) }) }
            if style.isOwn {
                if !style.earlier.isEmpty { items.append(.submenu("Earlier Versions", style.earlier.map { revision in .action("Version \(revision)") { shelf.restore(style, revision: revision) } })) }
                items += [.divider, .action("Rename \(style.title)…") { ask(.rename(style), style.title) }, .action("Forget \(style.title)") { shelf.forget(style) }]
            }
        }
        if let look {
            let all = Set(use.groups(look).flatMap(\.lines).filter { !$0.more.isEmpty }.map(\.id)), isOpen = all.isSubset(of: opened.lines)
            items += [.divider, .action("Show Every Value", checked: isOpen) { opened.lines = isOpen ? [] : all }]
        }
        return items
    }
}

extension StyleShelf {
    /// The copy is what stands in front of him: a value that he changed by hand since he took the style goes with it.
    func take(copyOf style: LookStyle, as title: String) {
        if style.id == chosenStyle?.id, isChanged { save(as: title, over: nil) } else { copy(style, as: title) }
    }

    /// He changed something since he took the style.
    var isChanged: Bool {
        guard let style = chosenStyle, let look else { return false }
        return look.bare != style.look.bare
    }

    /// The style of the library when it is newer than the copy in this edit.
    var newer: LookStyle? {
        guard let style = chosenStyle, let copy = look?["from.revision"]?.number, Int(copy) < style.revision else { return nil }
        return style
    }
}
