import GenesisKit
import SwiftUI

/// The ready choices of a tool as dark pictures in rows, with their names under them. The chosen one has a ring.
public struct ToolTiles<Choice: Identifiable, Picture: View>: View {
    let choices: [Choice]
    let chosen: Choice.ID?
    let columns: Int
    let height: CGFloat
    let isNamed: Bool
    let title: (Choice) -> String
    let pick: (Choice) -> Void
    let picture: (Choice) -> Picture

    /// `isNamed` false: the picture says it already, and the name is only its tooltip.
    public init(_ choices: [Choice], chosen: Choice.ID?, columns: Int = 4, height: CGFloat = 50, isNamed: Bool = true, title: @escaping (Choice) -> String,
                pick: @escaping (Choice) -> Void, @ViewBuilder picture: @escaping (Choice) -> Picture) {
        self.choices = choices
        self.chosen = chosen
        self.columns = columns
        self.height = height
        self.isNamed = isNamed
        self.title = title
        self.pick = pick
        self.picture = picture
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.toolTiles")
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10, alignment: .top), count: columns), spacing: isNamed ? 8 : 9) {
            ForEach(choices) { choice in
                ToolTile(title: title(choice), isOn: choice.id == chosen, height: height, isNamed: isNamed, act: { pick(choice) }) { picture(choice) }.rowLive(true)
            }
        }
        // The ring stands outside of its tile.
        .padding(.top, 6)
    }
}

private struct ToolTile<Picture: View>: View {
    let title: String
    let isOn: Bool
    let height: CGFloat
    let isNamed: Bool
    let act: () -> Void
    @ViewBuilder let picture: Picture
    @Environment(\.editorSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("kit.toolTile")
        let shape = RoundedRectangle(cornerRadius: 13, style: .continuous)
        LiveButton(tooltip: isNamed ? nil : title, action: act) {
            VStack(spacing: 8) {
                picture
                    .frame(maxWidth: .infinity, minHeight: height, maxHeight: height)
                    .background(Color(red: 0.067, green: 0.067, blue: 0.078))
                    .clipShape(shape)
                    .overlay { if isOn { RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(skin.colors.text, lineWidth: 3).padding(-5.5) } }
                if isNamed {
                    Text(verbatim: title).font(.system(size: 12, weight: isOn ? .bold : .semibold, design: .rounded)).foregroundStyle(isOn ? skin.colors.text : skin.colors.dim).lineLimit(2).multilineTextAlignment(.center)
                        .lineSpacing(-1).minimumScaleFactor(0.8).padding(.horizontal, -2)
                }
            }
            .contentShape(Rectangle())
        }
        .accessibilityLabel(title)
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}
