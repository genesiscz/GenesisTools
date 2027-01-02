import GenesisKit
import SwiftUI

/// The signs of all tools in one column. The open one is a field in its colour, as the head of its page beside it. They
/// stand closer in a low window, and scroll when even that is not enough. Every sign keeps its word there, at a size that a
/// person can read who sees the rail for the first time: the room comes from the gaps and from the signs.
public struct ToolRail: View {
    let table: ToolTable
    let open: EditorToolID?
    let context: ToolContext
    @Environment(\.editorSkin) private var skin

    public init(_ table: ToolTable, open: EditorToolID?, context: ToolContext) {
        self.table = table
        self.open = open
        self.context = context
    }

    /// The tools with a sign: the ones that this edit has a use for, and the open one, which a key or a link can open
    /// although the edit has nothing for it.
    static func tools(_ table: ToolTable, open: EditorToolID?, context: ToolContext) -> [EditorTool] {
        table.tools.filter { $0.name.group != .head && ($0.id == open || $0.isShown(context)) }
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.toolRail")
        let tools = Self.tools(table, open: open, context: context), groups = ToolGroups.of(tools)
        VStack(spacing: 0) {
            GeometryReader { place in
                let row = ToolGroups.row(room: place.size.height, tools: tools.count, groups: groups.count)
                ScrollViewReader { reader in
                    ScrollView(.vertical) {
                        VStack(spacing: 0) {
                            ForEach(Array(groups.enumerated()), id: \.offset) { index, group in
                                if index > 0 { skin.colors.hairline.frame(width: 34, height: 1).frame(height: row.gap) }
                                ForEach(group, id: \.id) { tool in
                                    ToolSign(id: tool.id, name: tool.name, key: tool.key, isOn: tool.id == open, badge: tool.badge(context), height: row.pitch - 3) { context.open(tool.id == open ? nil : tool.id) }
                                        .equatable()
                                        .frame(height: row.pitch)
                                        .id(tool.id)
                                }
                            }
                        }
                        .frame(maxWidth: .infinity)
                        .scrollOverflowContent()
                    }
                    .scrollIndicators(.never)
                    .scrollBounceBehavior(.basedOnSize)
                    .scrollOverflowHints()
                    .onChange(of: open, initial: true) { _, open in if let open { reader.scrollTo(open) } }
                }
            }
            IconButton(systemName: "sidebar.left", tooltip: "All tools (Esc)", size: 14) { context.open(nil) }
                .frame(height: 34)
                .accessibilityIdentifier("tool.all")
        }
        .padding(.top, ToolGroups.top)
        .padding(.bottom, 4)
        .frame(width: ToolLayout.rail)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Tools")
    }
}

/// Equal signs are not drawn again. The press is left out of the comparison: it only says which tool this sign opens.
private struct ToolSign: View, Equatable {
    let id: EditorToolID
    let name: ToolName
    let key: String?
    let isOn: Bool
    let badge: String?
    let height: CGFloat
    let act: () -> Void
    @Environment(\.editorSkin) private var skin
    @State private var isPointed = false

    static func == (a: ToolSign, b: ToolSign) -> Bool { a.id == b.id && a.name == b.name && a.key == b.key && a.isOn == b.isOn && a.badge == b.badge && a.height == b.height }

    var body: some View {
        let _ = RenderProbe.hit("kit.toolSign")
        let isRoomy = height > 47, isLow = height < 38
        let letters: CGFloat = name.word.count > 9 ? 10.2 : isRoomy ? 11.5 : 10.5
        // lint-rules-ignore: short list (at most 18 tools)
        Button(action: act) {
            VStack(spacing: isRoomy ? 5 : isLow ? 1 : 2) {
                Image(systemName: name.symbol).font(.system(size: isRoomy ? 16 : isLow ? 12 : 14, weight: .bold)).frame(height: isRoomy ? 18 : isLow ? 13 : 15)
                    .foregroundStyle(isOn ? ToolInk.ink : name.signColor)
                    .overlay(alignment: .topTrailing) { if let badge { ToolBadge(badge).offset(x: 17, y: -7) } }
                Text(verbatim: name.word).font(.system(size: letters, weight: .bold, design: .rounded))
                    .foregroundStyle(isOn ? ToolInk.ink : skin.colors.dim).lineLimit(1).minimumScaleFactor(10 / letters)
            }
            .frame(width: 68, height: height)
            // The open tool closes at a click, so it answers the pointer too.
            .background(isOn ? name.color : skin.colors.text.opacity(isPointed ? 0.06 : 0), in: RoundedRectangle(cornerRadius: 15, style: .continuous))
            .brightness(isOn && isPointed ? 0.07 : 0)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isPointed = $0 }
        .instantTooltip([name.title, key.map { "(\($0))" }].compactMap { $0 }.joined(separator: " "))
        .accessibilityLabel(name.title)
        .accessibilityValue(badge ?? "")
        .accessibilityAddTraits(isOn ? .isSelected : [])
        .accessibilityIdentifier("tool.\(id.rawValue)")
    }
}

/// Words and marks on the colour of a tool, the same on a dark and on a light Mac.
enum ToolInk {
    static let ink = Color(red: 0.067, green: 0.067, blue: 0.067)
}

struct ToolBadge: View {
    let text: String
    init(_ text: String) { self.text = text }

    var body: some View {
        Text(verbatim: text).font(.system(size: 11, weight: .heavy, design: .rounded).monospacedDigit()).foregroundStyle(ToolInk.ink)
            .padding(.horizontal, 5).frame(minWidth: 18, minHeight: 18).background(EditorSkin.pair(0xFFC24B, 0xF0A92E), in: Capsule())
    }
}
