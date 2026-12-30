import GenesisKit
import SwiftUI

/// The page of a tool: the ready choices on a field in the tool's colour, and under it every value of what is chosen. The
/// list of what the edit has of this tool (`EditorTool.list`) comes last where no room is beside the picture. A part
/// without content takes no room. The field stands still, the rest scrolls under it.
public struct ToolPage<Ready: View, Chosen: View>: View {
    let id: EditorToolID
    let says: String?
    let ready: Ready
    let chosen: Chosen
    private var keys: AnyView?
    @Environment(\.editorSkin) private var skin
    @Environment(\.toolList) private var list

    /// `says` names what is chosen now, beside the title: "Yellow punch", "Zoom 2 of 5".
    public init(_ id: EditorToolID, says: String? = nil, @ViewBuilder ready: () -> Ready, @ViewBuilder chosen: () -> Chosen) {
        self.id = id
        self.says = says
        self.ready = ready()
        self.chosen = chosen()
    }

    /// What stands at the right of the title: a switch for the whole tool, "All 33", a menu.
    public func keys(@ViewBuilder _ keys: () -> some View) -> Self {
        var copy = self
        copy.keys = AnyView(keys())
        return copy
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.toolPage")
        let shape = RoundedRectangle(cornerRadius: 26, style: .continuous)
        GeometryReader { place in
            VStack(spacing: 0) {
                field(maxHeight: place.size.height * 0.5)
                ScrollView(.vertical) {
                    VStack(alignment: .leading, spacing: 0) {
                        ToolExtra("head")
                        PartsInTurns(atOnce: 1, place: ToolTurn.below) { chosen }
                        if let list { list }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    // The line over the first section: nothing is before it.
                    .padding(.top, -1)
                    .clipped()
                    .padding(.bottom, 14)
                    .scrollOverflowContent()
                }
                .scrollBounceBehavior(.basedOnSize)
                .scrollOverflowHints(fade: 40)
                .kitLook(.keys)
            }
        }
        .environment(\.editorSkin, skin.onPage(of: id))
        .background { shape.fill(skin.colors.panel).allowsHitTesting(false) }
        .clipShape(shape)
    }

    private func field(maxHeight: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                Text(verbatim: ToolNames[id].title).font(.system(size: 20, weight: .heavy, design: .rounded)).tracking(-0.4).foregroundStyle(ToolInk.ink).lineLimit(1).fixedSize()
                    .titlebarLabel().accessibilityAddTraits(.isHeader)
                // Two letters of a name say nothing: where it has no room, it is not there.
                if let says {
                    ViewThatFits(in: .horizontal) {
                        Text(verbatim: says).font(.system(size: 12.5, weight: .semibold, design: .rounded)).foregroundStyle(ToolInk.ink.opacity(0.75)).lineLimit(1).titlebarLabel()
                        Color.clear.frame(width: 1, height: 1)
                    }
                }
                Spacer(minLength: 0)
                // The title and the keys keep their words; what is chosen gives way.
                if let keys { keys.fixedSize(horizontal: true, vertical: false).layoutPriority(1) }
            }
            .frame(minHeight: 29)
            .padding(.horizontal, ToolMeasure.edge)
            if Ready.self != EmptyView.self {
                // The room at the sides and under it is inside the scroll, or that would cut the ring of a tile and the foot of a key.
                RoomAround(top: 9) {
                    // One column: `ready` may be two views, a search field over the tiles, and the layouts here have room for the first one only.
                    FittedScroll(maxHeight: maxHeight) {
                        RoomAround(bottom: 4) { VStack(alignment: .leading, spacing: 9) { ready }.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, ToolMeasure.edge) }
                    }
                }
            }
        }
        .padding(.vertical, 13)
        // The field is light on a dark Mac too, so what stands on it is drawn as on a light one.
        .environment(\.editorSkin, skin.onPanel(of: id))
        .environment(\.colorScheme, .light)
        .kitLook(.paper)
        .tint(ToolInk.ink)
        .background {
            let shape = RoundedRectangle(cornerRadius: 26, style: .continuous)
            // The line shows a white field on the pale page of a light window.
            shape.fill(ToolNames[id].color).overlay { shape.strokeBorder(.black.opacity(0.07), lineWidth: 1) }.allowsHitTesting(false)
        }
    }
}

private struct ToolExtrasKey: EnvironmentKey { static let defaultValue: [String: AnyView] = [:] }

public extension EnvironmentValues {
    /// What another part of the app adds to the page of a shared tool, by the name of the place where it stands.
    var toolExtras: [String: AnyView] {
        get { self[ToolExtrasKey.self] }
        set { self[ToolExtrasKey.self] = newValue }
    }
}

/// A place on the page of a shared tool for what only one kind of edit has. It takes no room while nobody fills it.
public struct ToolExtra: View {
    let place: String
    @Environment(\.toolExtras) private var extras

    public init(_ place: String) { self.place = place }
    public var body: some View { if let extra = extras[place] { extra } }
}

/// Room over and under a view, and none around one that is empty now.
private struct RoomAround: Layout {
    var top: CGFloat = 0
    var bottom: CGFloat = 0

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let size = subviews.first?.sizeThatFits(inner(proposal)), size.height > 0.5 else { return CGSize(width: proposal.width ?? 0, height: 0) }
        return CGSize(width: size.width, height: size.height + top + bottom)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: CGPoint(x: bounds.minX, y: bounds.minY + (bounds.height > 0.5 ? top : 0)), proposal: inner(proposal))
    }

    private func inner(_ proposal: ProposedViewSize) -> ProposedViewSize { ProposedViewSize(width: proposal.width, height: proposal.height.map { max(0, $0 - top - bottom) }) }
}

/// The measures of a page.
enum ToolMeasure {
    static let edge: CGFloat = 16
}

/// A group of values on a page, with a line over it.
public struct ToolSection<Trailing: View, Content: View>: View {
    let title: String?
    let trailing: Trailing
    let content: Content
    @Environment(\.editorSkin) private var skin
    @Environment(\.toolListPlace) private var place

    /// `trailing` stands at the right of the title: a number, a small key, a switch for the group.
    public init(_ title: String? = nil, @ViewBuilder content: () -> Content, @ViewBuilder trailing: () -> Trailing) {
        self.title = title
        self.trailing = trailing()
        self.content = content()
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.toolSection")
        let isDesk = place == .desk
        VStack(alignment: .leading, spacing: isDesk ? 7 : 5) {
            if let title {
                HStack(spacing: 8) {
                    Text(verbatim: title).font(.system(size: isDesk ? 14.5 : 13.5, weight: .bold, design: .rounded)).foregroundStyle(skin.colors.text).accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 0)
                    trailing.font(.system(size: 12.5, weight: .semibold, design: .rounded)).foregroundStyle(skin.colors.dim)
                }
                .frame(minHeight: isDesk ? 26 : 22)
            }
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, isDesk ? 0 : 9)
        .padding(.bottom, isDesk ? 20 : 0)
        .overlay(alignment: .top) { if !isDesk { skin.colors.hairline.frame(height: 1) } }
        .padding(.horizontal, isDesk ? 0 : ToolMeasure.edge)
    }
}

public extension ToolSection where Trailing == EmptyView {
    init(_ title: String? = nil, @ViewBuilder content: () -> Content) { self.init(title, content: content) { EmptyView() } }
}

public extension ToolSection where Trailing == Text {
    init(_ title: String, value: String, @ViewBuilder content: () -> Content) { self.init(title, content: content) { Text(verbatim: value) } }
}
