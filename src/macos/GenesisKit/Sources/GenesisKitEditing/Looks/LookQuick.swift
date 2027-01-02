import GenesisKit
import SwiftUI

/// The font of the chosen words for a small bar beside them: its name in its own letters, and the list of all fonts. The bar
/// gives the shape of its keys as a button style.
public struct LookQuickFont<Style: ButtonStyle>: View {
    let shelf: any StyleShelf
    let style: Style
    /// Two letters of the font and not its name, for a bar with little room.
    let isShort: Bool
    @State private var isOpen = false

    public init(_ shelf: any StyleShelf, style: Style, isShort: Bool = false) { (self.shelf, self.style, self.isShort) = (shelf, style, isShort) }

    public var body: some View {
        let _ = RenderProbe.hit("kit.lookQuickFont")
        let hand = LookHand(shelf: shelf), id = hand.value("type.font")?.text ?? "inter", weight = Int(hand.value("type.weight")?.number ?? 800), isLeaning = hand.value("type.italic")?.flag ?? false
        Button { isOpen.toggle() } label: {
            HStack(spacing: 5) {
                LookFittedName(text: isShort ? "Aa" : LookFonts.shared[id]?.title ?? id, font: { LookFonts.shared.font(id, size: $0, weight: weight, italic: isLeaning) }, sizes: [14, 12.5, 11, 9.5]).frame(maxWidth: 88).fixedSize(horizontal: true, vertical: false)
                Image(systemName: "chevron.down").font(.system(size: 8.5, weight: .heavy))
            }
        }
        .buttonStyle(style)
        .disabled(hand.why("type.font") != nil)
        .instantTooltip(hand.why("type.font") ?? "Font: \(LookFonts.shared[id]?.title ?? id)")
        .lookFontList(isOpen: $isOpen, door: shelf.fontDoor, chosen: id, isOptional: false) { picked in
            if let picked, picked != id { hand.set("type.font", to: .text(picked)) }
        }
        .accessibilityLabel("Font")
        .accessibilityValue(LookFonts.shared[id]?.title ?? id)
    }
}

/// How the chosen words come in, as one menu.
public struct LookQuickMove<Style: ButtonStyle>: View {
    let shelf: any StyleShelf
    let style: Style

    public init(_ shelf: any StyleShelf, style: Style) { (self.shelf, self.style) = (shelf, style) }

    public var body: some View {
        let _ = RenderProbe.hit("kit.lookQuickMove")
        if case .choice(let ways)? = LookField["come.how"]?.kind {
            let hand = LookHand(shelf: shelf), now = hand.value("come.how")?.text
            MenuButton(style: style, items: { ways.map { way in .action(way.title, checked: way.id == now) { hand.set("come.how", to: .text(way.id)) } } }) {
                HStack(spacing: 5) {
                    Text(verbatim: ways.first { $0.id == now }?.title ?? "Comes in").lineLimit(1).fixedSize()
                    Image(systemName: "chevron.down").font(.system(size: 8.5, weight: .heavy))
                }
            }
            .disabled(hand.why("come.how") != nil)
            .instantTooltip(hand.why("come.how") ?? "How it comes in")
            .accessibilityLabel("Comes in, \(ways.first { $0.id == now }?.title ?? "")")
        }
    }
}
