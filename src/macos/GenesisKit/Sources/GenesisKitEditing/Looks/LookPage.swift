import GenesisKit
import SwiftUI

/// The page of Captions, Text and Notes: the styles of the library for this use, and under them every value of the look with
/// its number. An editor gives it a `StyleShelf` and nothing else, so both editors have the same page.
public struct LookPage<Keys: View, More: View>: View {
    let shelf: any StyleShelf
    let keys: Keys
    let more: More
    let opened: LookOpened
    @State private var isAll = false
    @State private var isNarrow = false

    /// `keys` stand at the right of the title, as a switch for all captions. `more` is what this editor has beside looks, as
    /// `ToolSection`s under all values.
    public init(_ shelf: any StyleShelf, @ViewBuilder keys: () -> Keys, @ViewBuilder more: () -> More) { self.init(shelf, opened: .shared, keys: keys, more: more) }

    init(_ shelf: any StyleShelf, opened: LookOpened, @ViewBuilder keys: () -> Keys, @ViewBuilder more: () -> More) {
        (self.shelf, self.opened) = (shelf, opened)
        (self.keys, self.more) = (keys(), more())
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.lookPage")
        ToolPage(shelf.use.tool, says: says) {
            LookGallery(shelf: shelf, isAll: isAll)
        } chosen: {
            values
        }
        .keys {
            LookGalleryKeys(shelf: shelf, use: shelf.use, isAll: $isAll, opened: opened)
            keys
        }
        .environment(\.lookIsNarrow, isNarrow)
        .onGeometryChange(for: Bool.self) { $0.size.width < 350 } action: { isNarrow = $0 }
    }

    private var says: String? { shelf.chosenStyle.map { shelf.isChanged ? "\($0.title), changed" : $0.title } }

    @ViewBuilder private var values: some View {
        let words = shelf.rows(.words), end = shelf.rows(.end)
        if !shelf.scopes.isEmpty { ToolSection { LookScopes(shelf: shelf) } }
        if !words.isEmpty { ToolSection { LookOwnRows(rows: words) } }
        if let look = shelf.look {
            let hand = LookHand(shelf: shelf)
            ForEach(shelf.use.groups(look, hasSize: !shelf.rows(.size).isEmpty)) { LookGroupView(group: $0, hand: hand, opened: opened) }
        }
        if let keys = shelf.keys { KeySection(keys, changes: "its place, size, opacity or turn") }
        if !end.isEmpty { ToolSection { InspectorRows(end) } }
        more
    }
}

public extension LookPage where More == EmptyView {
    init(_ shelf: any StyleShelf, @ViewBuilder keys: () -> Keys) { self.init(shelf, keys: keys) { EmptyView() } }
}

public extension LookPage where Keys == EmptyView, More == EmptyView {
    init(_ shelf: any StyleShelf) { self.init(shelf, opened: .shared) }
    internal init(_ shelf: any StyleShelf, opened: LookOpened) { self.init(shelf, opened: opened) { EmptyView() } more: { EmptyView() } }
}

/// Which words a change is for.
private struct LookScopes: View {
    let shelf: any StyleShelf

    var body: some View {
        let _ = RenderProbe.hit("kit.lookScopes")
        GenSegmentedTabs("What the values are for", items: shelf.scopes.map { .init($0.id, $0.title, isEnabled: $0.why == nil) },
                         selection: Binding(get: { shelf.scope ?? "" }, set: { shelf.scope = $0 }), identifier: "look.scope", fillsWidth: true)
            .lookTip(shelf.scopes.compactMap(\.why).first)
    }
}
