import SwiftUI

/// Where the three parts of the window stand, computed from its size alone. Nothing in a page is measured and sent back, so
/// no layout can feed itself: the window is laid out once for each size.
struct ShellLayout: Equatable {
    static let smallest = CGSize(width: 1100, height: 720)
    /// Below this width the side list shows only its signs, and a row of cards has four and not five.
    static let narrowBelow: CGFloat = 1240
    static let wideList: CGFloat = 208
    /// The three buttons of the window end at 79, and they must stand on the list and not across its edge.
    static let narrowList: CGFloat = 86

    let size: CGSize
    var isListHidden = false
    /// The width that a person dragged the list to.
    var listWidth = ShellLayout.wideList

    var isNarrow: Bool { size.width < Self.narrowBelow }
    var list: CGFloat { isListHidden ? 0 : isNarrow ? Self.narrowList : min(300, max(Self.wideList, listWidth)) }

    /// Without the list the three buttons of the window stand over the page, so it begins under them.
    var head: CGFloat { isListHidden ? 34 : 0 }

    /// The height of a page. A message stands in a strip of its own under it.
    func room(withMessage: Bool) -> CGFloat { size.height - head - (withMessage ? ShellNotice.height : 0) }

    /// The clip on the stage: its height follows the window, and it is never wider than the stage can hold.
    var clip: CGSize {
        let height = min(max(420, size.height - 224), 1100)
        return CGSize(width: (height * 9 / 16).rounded(), height: height.rounded())
    }

    var stage: CGFloat { max(380, clip.width + 100) }

    /// The middle part, with or without the side list.
    func middle(withList: Bool = true) -> CGFloat { max(0, size.width - stage - (withList ? list : 0)) }

    /// A row of cards that fills `width`: how many, how wide and how far apart. When one card would stand alone in a second row,
    /// all of them get a little smaller and stand in one.
    static func row(in width: CGFloat, card: CGFloat = ClipsMeasure.card.width, atLeast: Int = 4, of cards: Int = 0) -> (count: Int, width: CGFloat, gap: CGFloat) {
        let whole = wholeRow(in: width, card: card, atLeast: atLeast), small = ((width - 12 * CGFloat(cards - 1)) / CGFloat(max(1, cards))).rounded(.down)
        if cards == whole.count + 1, small >= card * 0.78 { return (cards, small, 12) }
        return whole
    }

    private static func wholeRow(in width: CGFloat, card: CGFloat, atLeast: Int) -> (count: Int, width: CGFloat, gap: CGFloat) {
        let gap = ClipsMeasure.cardGap
        let count = Int(((width + gap) / (card + gap)).rounded(.down))
        if count >= atLeast { return (count, card, count > 1 ? min(gap * 1.6, (width - CGFloat(count) * card) / CGFloat(count - 1)) : gap) }
        return (atLeast, ((width - 12 * CGFloat(atLeast - 1)) / CGFloat(atLeast)).rounded(.down), 12)
    }
}
