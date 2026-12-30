import GenesisKit
import SwiftUI

/// An element of the edit as a row in the list of its tool.
public struct ToolItem: Identifiable {
    public var id: ItemRef { ref }
    let ref: ItemRef
    let title: String
    let time: String?
    let note: String?
    let delete: (() -> Void)?

    /// `time` is where it starts, "0:12"; `note` stands at the right in small letters, "1.7 s".
    public init(_ ref: ItemRef, title: String, time: String? = nil, note: String? = nil, delete: (() -> Void)? = nil) {
        self.ref = ref
        self.title = title
        self.time = time
        self.note = note
        self.delete = delete
    }
}

/// What the edit has of one tool, in time order. A click chooses an element, a second one takes that back. Without an element
/// it takes no room.
public struct ToolItems: View {
    let tool: EditorToolID
    let title: String
    let items: [ToolItem]
    let context: ToolContext
    @Environment(\.toolListPlace) private var place

    /// `title` says what and how many: "All 5 joins".
    public init(_ tool: EditorToolID, title: String, items: [ToolItem], context: ToolContext) {
        self.tool = tool
        self.title = title
        self.items = items
        self.context = context
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.toolItems")
        if !items.isEmpty {
            ToolSection(title) {
                LazyVStack(spacing: 0) {
                    ForEach(items) { item in
                        let isOn = context.chosen == item.ref
                        ToolItemRow(item: item, color: ToolNames[tool].color, isOn: isOn) { context.choose(isOn ? nil : item.ref) }.liveRow(selected: isOn)
                    }
                }
                // On a page the words of a row stand under the title; the desk ends at the edge of a row.
                .padding(.horizontal, place == .desk ? 0 : -9)
            }
        }
    }
}

private struct ToolItemRow: View {
    let item: ToolItem
    let color: Color
    let isOn: Bool
    let choose: () -> Void
    @Environment(\.editorSkin) private var skin
    @Environment(\.toolListPlace) private var place

    var body: some View {
        let _ = RenderProbe.hit("kit.toolItemRow")
        let isDesk = place == .desk, isFull = isDesk && isOn, quiet = isFull ? ToolInk.ink.opacity(0.7) : skin.colors.dim
        HStack(spacing: 4) {
            LiveButton(tooltip: nil, pressable: true, action: choose) {
                HStack(spacing: 12) {
                    if let time = item.time {
                        Text(verbatim: time).font(.system(size: 12.5, weight: .semibold, design: .rounded).monospacedDigit()).foregroundStyle(quiet).frame(minWidth: 40, alignment: .leading)
                    }
                    Text(verbatim: item.title).font(.system(size: isDesk ? 14 : 13, weight: .semibold, design: .rounded)).foregroundStyle(isFull ? ToolInk.ink : skin.colors.text)
                        .lineLimit(1).truncationMode(.tail)
                    Spacer(minLength: 6)
                    if let note = item.note { Text(verbatim: note).font(.system(size: 12, weight: .semibold, design: .rounded).monospacedDigit()).foregroundStyle(quiet).lineLimit(1) }
                }
                .contentShape(Rectangle())
            }
            .accessibilityLabel([item.title, item.time, item.note].compactMap { $0 }.joined(separator: ", "))
            .accessibilityAddTraits(isOn ? .isSelected : [])
            if let delete = item.delete { IconButton(systemName: "trash", tooltip: "Delete \(item.title)", size: 11, tint: isFull ? ToolInk.ink : nil, action: delete) }
        }
        .padding(.leading, 9)
        .padding(.trailing, item.delete == nil ? 9 : 2)
        .frame(height: 31)
        .background(isFull ? color : isOn ? skin.colors.well : .clear, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
}
