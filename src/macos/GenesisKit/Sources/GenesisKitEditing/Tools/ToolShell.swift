import GenesisKit
import SwiftUI

/// An editor made of tools: the signs with one page at the left, the picture in its room, and under it the keys and the
/// timeline. The window gives the head, the picture, the keys and the timeline, and says which tool is open.
///
/// It reaches up into the title bar. Its hosting view needs `safeAreaRegions = []`, or a list near the title bar takes the
/// clicks that move and zoom the window.
public struct ToolShell<Head: View, Stage: View, Start: View, Keys: View, Timeline: View>: View {
    let table: ToolTable
    let open: EditorToolID?
    let context: ToolContext
    let shape: CGFloat
    let timelineHeight: (CGFloat) -> CGFloat
    let room: Color?
    let head: (ToolLayout) -> Head
    let stage: Stage
    let start: Start
    let keys: Keys
    let timeline: (CGFloat) -> Timeline
    @Environment(\.editorSkin) private var skin

    /// - shape: the width of the picture over its height.
    /// - room: the ground behind the picture, when the window has a colour of its own for it.
    /// - timelineHeight: how high the timeline wants to be in a window of this height.
    /// - start: what stands beside an upright picture while no tool is open.
    /// - timeline: gets the width that it has.
    public init(_ table: ToolTable, open: EditorToolID?, context: ToolContext, shape: CGFloat, room: Color? = nil, timelineHeight: @escaping (CGFloat) -> CGFloat,
                @ViewBuilder head: @escaping (ToolLayout) -> Head, @ViewBuilder stage: () -> Stage, @ViewBuilder start: () -> Start,
                @ViewBuilder keys: () -> Keys, @ViewBuilder timeline: @escaping (CGFloat) -> Timeline) {
        self.table = table
        self.open = open
        self.context = context
        self.shape = shape
        self.room = room
        self.timelineHeight = timelineHeight
        self.head = head
        self.stage = stage()
        self.start = start()
        self.keys = keys()
        self.timeline = timeline
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.toolShell")
        GeometryReader { window in
            let place = ToolLayout(size: window.size, shape: shape, timeline: timelineHeight(window.size.height))
            ZStack(alignment: .topLeading) {
                // The grounds take no clicks: under the title bar they belong to the window, which moves and zooms with them.
                (room ?? skin.colors.stage).allowsHitTesting(false).at(place.room)
                ToolColumn(table, open: open, context: context, listStands: place.desk == nil ? .page : .desk)
                    .at(CGRect(x: 0, y: 0, width: place.column, height: place.size.height))
                if let desk = place.desk {
                    SwapsInTurn(ToolShown(tool: open, isRead: context.isRead), place: ToolTurn.desk, isAtOnce: !context.isRead) {
                        if !context.isRead { Color.clear } else if let open, let tool = table[open] { ToolDesk(tool: tool, context: context) } else { start }
                    }
                    .at(desk)
                }
                stage.at(place.stage)
                head(place).at(place.head)
                keys.at(place.keys)
                timeline(place.timeline.width).at(place.timeline)
            }
        }
        .background { skin.colors.window.allowsHitTesting(false) }
    }
}

private extension View {
    func at(_ place: CGRect) -> some View { frame(width: place.width, height: place.height).offset(x: place.minX, y: place.minY) }
}

/// Where the list of a tool stands: at the end of its page, or on the desk beside an upright picture.
public enum ToolListPlace: Sendable { case page, desk }

private struct ToolListPlaceKey: EnvironmentKey { static let defaultValue = ToolListPlace.page }
private struct ToolListKey: EnvironmentKey { static let defaultValue: AnyView? = nil }

public extension EnvironmentValues {
    internal(set) var toolListPlace: ToolListPlace {
        get { self[ToolListPlaceKey.self] }
        set { self[ToolListPlaceKey.self] = newValue }
    }

    /// The list that a page draws after its values.
    internal var toolList: AnyView? {
        get { self[ToolListKey.self] }
        set { self[ToolListKey.self] = newValue }
    }
}

/// The list of the open tool beside the picture.
struct ToolDesk: View {
    let tool: EditorTool
    let context: ToolContext

    var body: some View {
        let _ = RenderProbe.hit("kit.toolDesk")
        if let list = tool.list {
            ScrollView(.vertical) { list(context).frame(maxWidth: .infinity, alignment: .leading).scrollOverflowContent() }
                .scrollIndicators(.never)
                .scrollBounceBehavior(.basedOnSize)
                .scrollOverflowHints()
                .environment(\.toolListPlace, .desk)
                .kitLook(.keys)
        }
    }
}
