import SwiftUI

/// What the inspector shows for a multi-row selection (⌘-click, ⇧-click, ⌘A): how many rows, how many of each state,
/// and the verbs that take many items in one call. Confirm takes the fixed rows, Accept the spotted ones, and Drop the
/// rows still open, with one reason for all. Esc or Clear goes back to the one open row.
public struct WorkSelectionSummary: View {
    @ObservedObject var model: WorkScreenModel
    /// A bar under the list (the narrow placement) rather than the inspector pane: no list of titles.
    var compact: Bool
    @State private var why = ""

    public init(model: WorkScreenModel, compact: Bool = false) {
        self.model = model
        self.compact = compact
    }

    static let listed = 12

    public var body: some View {
        let refs = model.selectedRefs
        let items = model.selectedItems
        let fixed = items.filter { $0.state == "fixed" }.map(\.id)
        let spotted = items.filter { $0.state == "spotted" }.map(\.id)
        let open = Self.droppable(items)
        let busy = refs.contains(where: model.pending.contains)
        VStack(alignment: .leading, spacing: compact ? 8 : 14) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("\(Plural.count(refs.count, "item")) selected")
                    .font(compact ? .system(size: 12.5, weight: .semibold) : .title3.weight(.semibold))
                    .accessibilityAddTraits(.isHeader)
                Text(Self.states(items, unread: refs.count - items.count)).font(.system(size: 11)).foregroundStyle(.secondary)
                Spacer(minLength: 8)
                KitButton("Clear", kind: .ghost, size: .small, tooltip: "Select one row again (Esc)",
                          identifier: "work.selection.clear") { model.clearMultiSelection() }
            }
            WrapLayout(spacing: 8, lineSpacing: 6) {
                if !fixed.isEmpty {
                    KitButton("Confirm \(fixed.count)", symbol: "checkmark.seal", kind: .primary, size: .small,
                              tooltip: "Confirm the fixed rows: each becomes done and keeps the agent's proof",
                              identifier: "work.selection.confirm") { Task { await model.write(.confirm(refs: fixed)) } }
                        .disabled(busy)
                }
                if !spotted.isEmpty {
                    KitButton("Accept \(spotted.count)", symbol: "checkmark.circle", size: .small,
                              tooltip: "Accept the spotted rows as open work",
                              identifier: "work.selection.accept") { Task { await model.write(.acceptMany(refs: spotted)) } }
                        .disabled(busy)
                }
                if !open.isEmpty {
                    WorkReasonButton(kind: .drop, title: Plural.count(open.count, "open item"), busy: busy,
                                     identifier: "work.selection.drop", text: $why) { text in
                        await model.write(.dropMany(refs: open, why: text))
                    }
                }
            }
            if !compact {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(items.prefix(Self.listed), id: \.id) { item in
                        HStack(spacing: 8) {
                            Image(systemName: WorkStateLook.symbol(item.state)).foregroundStyle(WorkStateLook.color(item.state))
                                .frame(width: 16).accessibilityHidden(true)
                            Text(verbatim: item.title).lineLimit(1).truncationMode(.tail)
                        }
                        .font(.system(size: 12))
                        .accessibilityElement(children: .combine)
                    }
                    if refs.count > Self.listed {
                        Text("and \(refs.count - Self.listed) more").font(.system(size: 11)).foregroundStyle(.secondary)
                    }
                }
            }
        }
        .padding(compact ? 12 : 16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("work.selection.summary")
    }

    /// The rows Drop can take: open ones, and no handoff, which the store cancels through its own action only.
    static func droppable(_ items: [WorkItemDetail.Item]) -> [String] {
        items.filter { !["done", "dropped"].contains($0.state) && $0.type != "handoff" }.map(\.id)
    }

    /// "3 fixed · 2 spotted", most first; rows the list has not read count as "not read".
    static func states(_ items: [WorkItemDetail.Item], unread: Int) -> String {
        let counts = Dictionary(grouping: items, by: \.state).mapValues(\.count)
            .sorted { $0.value == $1.value ? $0.key < $1.key : $0.value > $1.value }
        let parts = counts.map { "\($0.value) \(WorkWords.state($0.key).lowercased())" } + (unread > 0 ? ["\(unread) not read"] : [])
        return parts.joined(separator: " · ")
    }
}
