import GenesisKit
import SwiftUI

/// No tool is open: every tool with what the edit has of it, so that the first look at an edit says what is in it and what
/// else can be done.
struct ToolOverview: View {
    let table: ToolTable
    let context: ToolContext

    init(_ table: ToolTable, context: ToolContext) {
        self.table = table
        self.context = context
    }

    var body: some View {
        let _ = RenderProbe.hit("kit.toolOverview")
        let tools = table.shown(context), groups = ToolGroups.of(tools)
        GeometryReader { place in
            let pitch = ToolGroups.pitch(room: place.size.height, tools: tools.count, groups: groups.count, between: 45...66)
            ScrollView(.vertical) {
                VStack(spacing: ToolGroups.gap) {
                    ForEach(Array(groups.enumerated()), id: \.offset) { _, group in
                        VStack(spacing: 0) {
                            ForEach(group, id: \.id) { tool in OverviewRow(tool: tool, context: context, height: pitch, isLast: tool.id == group.last?.id) }
                        }
                    }
                }
                .scrollOverflowContent()
            }
            .scrollIndicators(.never)
            .scrollBounceBehavior(.basedOnSize)
            .scrollOverflowHints()
        }
        .padding(.top, ToolGroups.top)
        .padding(.bottom, 14)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("All tools")
        .accessibilityIdentifier("tool.overview")
    }
}

private struct OverviewRow: View {
    let tool: EditorTool
    let context: ToolContext
    let height: CGFloat
    let isLast: Bool
    @Environment(\.editorSkin) private var skin
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("kit.overviewRow")
        let name = tool.name, side = min(38, height - 11), says = tool.says(context), shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        // lint-rules-ignore: short list (at most 18 tools)
        Button { context.open(tool.id) } label: {
            HStack(spacing: 0) {
                Image(systemName: name.symbol).font(.system(size: 16, weight: .bold)).foregroundStyle(ToolInk.ink)
                    .frame(width: side, height: side)
                    .background(shape.fill(name.color))
                    .background(shape.fill(name.footColor).offset(y: 3))
                    .frame(width: ToolLayout.rail)
                HStack(spacing: 14) {
                    VStack(alignment: .leading, spacing: height > 52 ? 3 : 1) {
                        HStack(spacing: 7) {
                            Text(verbatim: name.title).font(.system(size: 15, weight: .heavy, design: .rounded)).foregroundStyle(skin.colors.text)
                            if let key = tool.key { Text(verbatim: key).font(.system(size: 12, weight: .bold, design: .rounded)).foregroundStyle(skin.colors.dim) }
                        }
                        if let says { Text(verbatim: says).font(.system(size: 12.5)).foregroundStyle(skin.colors.dim) }
                    }
                    .lineLimit(1)
                    Spacer(minLength: 0)
                    if let badge = tool.badge(context) { ToolBadge(badge) }
                    if let glance = tool.glance {
                        glance(context).frame(maxWidth: 104, maxHeight: min(40, height - 12), alignment: .trailing)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                }
                .frame(maxHeight: .infinity)
                .overlay(alignment: .bottom) { if !isLast { skin.colors.hairline.frame(height: 1) } }
                .padding(.trailing, 20)
            }
            .frame(height: height)
            .background(skin.colors.text.opacity(isPointed ? 0.05 : 0), in: RoundedRectangle(cornerRadius: 15, style: .continuous).inset(by: 2))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isPointed = $0 }
        .accessibilityLabel(name.title)
        .accessibilityValue([says, tool.badge(context)].compactMap { $0 }.joined(separator: ", "))
        .accessibilityIdentifier("tool.\(tool.id.rawValue)")
    }
}
