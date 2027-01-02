import GenesisKit
import SwiftUI

/// The left side of an editor, as high as its window: the list of all tools, or the signs of the tools with the page of the
/// one that is open.
public struct ToolColumn: View {
    let table: ToolTable
    let open: EditorToolID?
    let context: ToolContext
    let listStands: ToolListPlace

    /// `listStands`: whether the page has the list of its tool at its end, or the window shows it beside the picture.
    public init(_ table: ToolTable, open: EditorToolID?, context: ToolContext, listStands: ToolListPlace = .page) {
        self.table = table
        self.open = open
        self.context = context
        self.listStands = listStands
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.toolColumn")
        if let open, let tool = table[open] {
            HStack(spacing: 0) {
                ToolRail(table, open: open, context: context)
                // The sign answers at once. The page and the desk follow one pass after the other, and the ones of before stand
                // until then.
                SwapsInTurn(ToolShown(tool: open, isRead: context.isRead), place: ToolTurn.page, isAtOnce: !context.isRead) {
                    if context.isRead {
                        tool.page(context).environment(\.toolList, listStands == .page ? tool.list?(context) : nil)
                    } else {
                        ToolPage(open) { EmptyView() } chosen: { EmptyView() }
                    }
                }
                    .padding(.vertical, ToolLayout.edge)
                    .padding(.trailing, ToolLayout.edge)
                    .accessibilityElement(children: .contain)
                    .accessibilityLabel(tool.name.title)
                    .accessibilityIdentifier("tool.page.\(open.rawValue)")
            }
        } else {
            ToolOverview(table, context: context)
        }
    }
}

/// What a page or a desk is made for. Another one is built anew, and nothing of the one before goes over to it.
struct ToolShown: Hashable {
    let tool: EditorToolID?
    let isRead: Bool
}

/// Which part of an editor is built first.
public enum ToolTurn {
    static let page = 0, desk = 1
    /// For the timeline of the window.
    public static let timeline = 2
    /// The parts of a page or a list that stand under its first ones.
    public static let below = 3
    /// What needs the whole page or list, such as a place to scroll to.
    public static let whole = 4
}

/// The groups of the tools with the room between two of them.
enum ToolGroups {
    static let gap: CGFloat = 9
    /// Room for the three buttons of the window over the first tool.
    static let top: CGFloat = 52

    @MainActor static func of(_ tools: [EditorTool]) -> [[EditorTool]] {
        tools.reduce(into: []) { groups, tool in
            if groups.last?.last?.name.group == tool.name.group { groups[groups.count - 1].append(tool) } else { groups.append([tool]) }
        }
    }

    /// From one tool to the next on the rail, and between two groups. Only where the usual rows would go under the edge do
    /// they stand closer.
    static func row(room: CGFloat, tools: Int, groups: Int) -> (pitch: CGFloat, gap: CGFloat) {
        let isLow = CGFloat(tools) * 41 + CGFloat(max(0, groups - 1)) * gap > room, gap = isLow ? 5 : gap
        return (pitch(room: room, tools: tools, groups: groups, gap: gap, between: isLow ? 34...41 : 41...66), gap)
    }

    /// From one tool to the next, in a column of this height.
    static func pitch(room: CGFloat, tools: Int, groups: Int, gap: CGFloat = gap, between range: ClosedRange<CGFloat>) -> CGFloat {
        let free = room - CGFloat(max(0, groups - 1)) * gap
        return min(range.upperBound, max(range.lowerBound, (free / CGFloat(max(1, tools))).rounded(.down)))
    }
}
